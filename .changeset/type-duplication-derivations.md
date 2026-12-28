---
"prism-liquidity-agent": patch
---

Type-level cleanup: remove hand-written duplicate type declarations and derive them from the existing source of truth (`extends`/`Pick`/`Omit`/`Partial`/mapped mutables). No runtime behavior changes.
