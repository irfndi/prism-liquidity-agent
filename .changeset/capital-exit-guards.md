---
"prism-liquidity-agent": patch
---

Capital-protection exits: make the position stop-loss (F2) and equity trailing-drawdown (F3)
comparisons integer-exact (1e-12 USD BigInt cross-multiplication, integer bps caps), add
seeded float-vs-integer equivalence sweeps, and port both to the Blood `capital` kernel family
with fixtures, parity entries and negative controls. No behaviour change beyond exactness.
