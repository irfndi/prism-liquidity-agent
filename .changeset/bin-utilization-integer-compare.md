---
"prism-liquidity-agent": patch
---

Bin utilization (F7) is now compared integer-exactly via cross-multiplied bin counts and an integer-bps threshold, with unknown provenance semantics unchanged, a seeded float-vs-integer equivalence sweep, and a Blood `bin-utilization` kernel family with fixtures, parity gate entry and replayed Lean laws. No behaviour change beyond exactness; TypeScript stays the source of truth.
