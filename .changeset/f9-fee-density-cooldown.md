---
"prism-liquidity-agent": patch
---

Make the low-yield fee-density cooldown integer-exact: quantize measured density to integer ppm at the derive point and interpolate in integer milliseconds (BigInt cross-multiplication, floor), with a seeded float-equivalence sweep and a Blood/Lean parity family.
