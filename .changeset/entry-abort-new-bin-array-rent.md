---
"prism-liquidity-agent": patch
---

Abort a live ENTER before signing when its funded range would initialize new DLMM bin-array accounts. Bin-array rent is a shared pool-level reserve (~0.07143744 SOL per 70-bin array) that is never refunded when the position closes, so the default-on `ENTRY_ABORT_NEW_BIN_ARRAY_RENT` gate now refuses a CONFIRMED new array with an audited `[new-bin-array-rent]` reason naming the exact count, SOL rent and USD value (never a fabricated USD figure without a live SOL price). The check runs before entry-prep funding when the deposit shape is known and again inside the adapter before `initializePositionAndAddLiquidityByStrategy`; an unreadable account read fails open, and EXIT/reclaim paths never consult the gate. The integer predicate carries Lean kernels/laws (`new_bin_array_rent_lamports` / `new_bin_array_rent_abort`) and a shadow-parity Blood `bin-array-rent` family with 57 fixture rows.
