---
"prism-liquidity-agent": patch
---

perf(engine): memoize USD decimal quantization and threshold compares, and binary-search ascending price observations for markouts and close prices. Gate, replay, and markout hot paths speed up without changing any decisions or outputs.
