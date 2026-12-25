---
"prism-liquidity-agent": minor
---

Add an active/range-band USD depth share cap for entry sizing (`ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION`, default 0.15, `0` = off) backed by measured bin reserves (`valueBinsUsd`/`activeBandDepthUsd`) in both wallet-fraction and slot-aware sizing plus the shared ENTER tail, a Lean `active_depth_cap_cents` kernel with monotonicity/cap-bound laws and parity vectors, and a `MIN_RANGE_HALF_WIDTH_PCT` config-conflict diagnostic that flags coverage floors impossible under the 70-bin single-position cap and names the implied minimum binStep.
