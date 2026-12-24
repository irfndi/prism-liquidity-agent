---
"prism-liquidity-agent": patch
---

feat(blood): add the integer-exact fee/IL decision kernel family (`engine/fee-il-exact.ts` + `native/blood/fee_il_kernels.blood`)

Pins the fixed-point model behind the fee/IL EXIT floor, ENTER floor and ×1.5 candidate gate, adds a seeded equivalence suite against the float oracle, and ships 241 Blood parity fixtures with negative controls. Production gates stay float (no live behaviour change).
