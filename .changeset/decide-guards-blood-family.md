---
"prism-liquidity-agent": patch
---

Move the quantized decision-core guards (yield-regression, trailing breach counter, loss-cap, IL dominance, hot-window, exit ladder and pre-candidate precedence) into the new Blood `decide-guards` kernel family with 83 frozen parity rows; the live yield-regression and trailing-breach gates now dispatch Blood primary and the offline replay mirror is pinned against the same family.
