---
"prism-liquidity-agent": patch
---

Drop the duplicate `expected_guard_accepts` column from the entry-band Blood parity fixture (it always equaled `expected_fits`), the generator, the parity schema and the Blood case struct.
