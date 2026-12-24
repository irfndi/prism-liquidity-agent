---
"prism-liquidity-agent": patch
---

Blood kernel lane: port the settlement sale-impact guard (integer-exact in TS since #831) and
the epoch-regression integer comparator layer, with fixture tables, parity gate entries,
replayed Lean laws and negative controls. No runtime wiring; TypeScript stays the source of
truth.
