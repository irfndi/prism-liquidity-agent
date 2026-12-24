---
"prism-liquidity-agent": patch
---

Bin utilization (F7) is now compared integer-exactly via cross-multiplied bin counts and an integer-bps threshold, with unknown provenance semantics unchanged, a seeded float-vs-integer equivalence sweep, and a Blood `bin-utilization` kernel family with fixtures, parity gate entry and replayed Lean laws. bps-grid thresholds compare identically to the float quotient; off-bps-grid thresholds round to the nearest bp, so a configured threshold such as 0.30001 can admit a pool whose float quotient sits within the ≤0.5 bp quantization band (e.g. 3/10 bins). TypeScript stays the source of truth.
